# feat/active-reviews - Test Contract

## Functional Behavior

- A review job whose status is queued, preparing, reviewing or posting is listed in the sidebar's Active group, whatever started it (review pane, auto review, retry).
- A review job that drafts, posts, fails, is cancelled or is interrupted leaves the Active group on its next `reviews/job_updated` frame.
- Review rows and chat rows share one list, newest run first; the group's count includes reviews.
- The Active group shows when only a review is running and no chat is.
- A review row names the PR (`#number` and title when known), shows a live timer from the job's start (its creation while queued), the step in the review pane's words, and the reviewer harness marks.
- Clicking a review row opens the Reviews screen with that job's detail open; a running job opens on its activity tab.
- On app start, reviews already running (the daemon outlives the app) are seeded from `reviews/review_overview`, which lists live jobs whatever their age.
- A job update that lands while the seed is loading wins over the seed's older copy of that job.
- No backend, protocol or generated artifact changes.

## Unit Tests

- `src/activeReviews.test.ts`: running vs ended statuses; `trackReview` adds, replaces and drops; `seedReviews` skips ended jobs and jobs already touched by a live update; `reviewSince` prefers `startedAt` over `createdAt`; rows sort newest first.

## Integration / Functional Tests

- `src/components/SidebarRunning.test.tsx`: a review row renders its name, step and count, merges with chat rows by start time, and calls `onOpenReview` with the job on click.
- `src/components/reviews/ReviewsScreen.test.tsx`: a `focusJob` prop opens that job's detail and calls `onJobFocused`, so a later visit opens on the overview.

## Smoke Tests

- `bunx tsc -b` passes.
- `bun run build` passes.
- Vitest passes for the touched files plus `BridgeSidebar` and `sidebarRunning` tests.

## E2E Tests

N/A for automation: the browser preview has no review runner. Screenshots render the real `SidebarRunning` with a running chat and a running review, dark and light.
