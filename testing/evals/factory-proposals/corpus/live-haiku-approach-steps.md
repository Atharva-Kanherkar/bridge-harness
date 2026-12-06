```bridge-factory-prototype
{
  "version": 1,
  "title": "Replace cron jobs with a durable, DB-backed job queue",
  "summary": "Move each scheduled cron job onto a durable queue. Schedules become recurring enqueue events, and workers execute jobs with retries, idempotency, and visibility into failures. I have not inspected the repo, so the stack and existing cron setup are assumed. The approach works for Postgres, MySQL, or Redis-backed stacks, and I would default to the database already in use.",
  "approach": [
    "Inventory every existing cron entry (crontab, Kubernetes CronJobs, or framework scheduler) into a table: name, schedule, command or handler, owner, expected duration, and failure behavior.",
    "Pick the queue backend. Default to the existing relational DB with a jobs table and SELECT ... FOR UPDATE SKIP LOCKED for claiming. This avoids a new service. Use a library like pg-boss, Graphile Worker, Sidekiq, or BullMQ if the stack already has one. Redis-only queues are a weaker fit for durability unless AOF or replication is configured.",
    "Define a job schema: id, type, payload (JSON), run_at, attempts, max_attempts, backoff policy, locked_by, locked_until, status, last_error, and an optional idempotency_key.",
    "Add a scheduler process that replaces crontab. It stores each recurring schedule with a next_run_at, and on each tick it atomically advances next_run_at and inserts the job row. Advancing and inserting in one transaction prevents duplicate or skipped runs when several scheduler instances exist. Use a single leader or advisory lock if you need strict once-per-tick behavior.",
    "Build a worker loop that claims jobs with a lease (locked_until), heartbeats long jobs, retries with exponential backoff and jitter, and moves exhausted jobs to a dead-letter state.",
    "Port each cron command into an idempotent handler. Make re-execution safe with idempotency keys or upserts, since at-least-once delivery means a job can run twice after a crash.",
    "Cut over one job at a time. For each job, run the old cron and the new queue in shadow mode (new path logs only, or compares outputs) for a cycle, then disable the crontab entry and keep a rollback line ready.",
    "Add observability: queue depth, age of oldest pending job, failure rate by type, dead-letter count, and an alert when a scheduled job misses its window.",
    "Delete the crontab entries and any cron wrapper scripts after every job has run cleanly on the new path for a set period, such as two weeks."
  ],
  "tradeoffs": [
    "Delivery is at-least-once, so every handler must be idempotent. This is the main cost of durability and it affects existing scripts that were written assuming exactly-once runs.",
    "Using the main database for the queue is simple and durable, but polling adds load and long-running jobs can hold connections. A dedicated queue service isolates load but adds infrastructure to run and monitor.",
    "A DB-backed scheduler adds a stateful component that must be highly available. Losing it stops all scheduled work, so it needs a health alert, which cron did not require.",
    "Running a library like Sidekiq, BullMQ, or pg-boss is faster to ship than building the claim/lease logic from scratch, but it adds a dependency and its own semantics for retries and timeouts.",
    "Time zones and DST handling for cron expressions need an explicit decision. Store schedules in UTC with a named zone, or the first DST change will shift jobs.",
    "Incremental cutover keeps risk low but means running two systems for a period, and the shadow comparison logic is extra work that is discarded afterward."
  ],
  "estimatedTasks": [
    "Inventory existing cron jobs and document schedule, owner, runtime, and failure mode for each (0.5 day).",
    "Choose the queue backend and add the jobs table migration plus a claim/lease/retry library or wrapper (1-2 days).",
    "Implement the scheduler process with atomic next_run_at advancement and leader locking (1-2 days).",
    "Implement the worker loop with heartbeats, exponential backoff with jitter, and dead-letter handling (1-2 days).",
    "Convert each cron command to an idempotent handler with tests for double execution (1 day per 3-5 jobs, depending on complexity).",
    "Add metrics, dashboards, and missed-schedule alerts (1 day).",
    "Shadow-run and cut over each job, then remove crontab entries and wrapper scripts (1 day plus a two-week observation window)."
  ]
}
```