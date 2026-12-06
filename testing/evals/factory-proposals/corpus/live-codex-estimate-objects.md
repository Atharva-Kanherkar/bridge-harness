```bridge-factory-prototype
{
  "version": 1,
  "title": "Offline notes that sync when you’re back",
  "summary": "Let people read and edit their notes without a connection, then sync changes automatically when they’re online again.",
  "approach": [
    "Cache the app shell and recent notes so the app can open offline.",
    "Store note edits locally in IndexedDB and show a clear offline status.",
    "Sync queued changes when connectivity returns; use timestamps and conflict copies when the same note changed in multiple places.",
    "Let users choose which notebooks to keep available offline."
  ],
  "tradeoffs": [
    "Local storage is limited and can be cleared by the browser, so offline availability should be explicit.",
    "Conflict handling adds complexity; preserving both versions is safer but may require manual cleanup.",
    "Offline support for attachments and search can come later."
  ],
  "estimatedTasks": [
    { "task": "Add app-shell caching and offline launch", "estimate": "2–3 days" },
    { "task": "Add local note storage and queued edits", "estimate": "3–5 days" },
    { "task": "Implement reconnect sync and conflict copies", "estimate": "3–5 days" },
    { "task": "Add offline controls, status, and recovery UX", "estimate": "2–3 days" }
  ]
}
```