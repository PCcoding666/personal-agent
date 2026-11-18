# Task trajectories — implementation plan

Build a read-only `/tasks` view of every locally owned task, independent of its chat session or source. Preserve existing uncommitted changes; add new files and small web entry-point links only. Do not restart the live service or execute phone/channel actions.

1. Add HTTP regression tests first: pagination and status filtering, task and owner isolation, legacy gaps, exact task-to-mobile-run evidence ownership, path/symlink rejection, local Host/Origin enforcement, and no mutation.
2. Implement `/api/tasks` and `/api/tasks/:id` from persisted task/event/approval/message metadata and the exact `task:<id>` trace link. Never infer ownership from a session or timestamps. Ambiguous shared traces fail closed. Show missing historical steps explicitly.
3. Read mobile run metadata only for that trace. Expose allowlisted step fields and PNG evidence through task-scoped URLs; exclude request bodies, checkpoints, logs and credentials. Validate real paths for every read.
4. Build a responsive list/detail UI with source, state, pagination, elapsed time, attempts, blocking reasons, control timeline and mobile run evidence. Refresh only read endpoints; stale requests cannot overwrite a newly selected task.
5. Run the focused tests, typecheck and full test suite; distinguish baseline failures from regressions. Report browser verification separately if not performed.

Verification uses temporary in-memory apps and fixture files only. No real mobile or WeChat execution is authorized by viewing this page.

## Standalone local viewer

Run `node --no-warnings scripts/task-traces.ts` from this repository, then open `http://127.0.0.1:8789/tasks`. The entry point reads `config/config.json` when present (otherwise defaults), supports `--config <file>` and `--port <port>`, and opens the configured database with `readOnly: true` plus SQLite `query_only`. It starts no application services, writes no `server.json`, and does not replace the existing workbench. Stop the viewer with Ctrl+C. `/tasks` is also integrated in the main server for its next normal restart.

Historical limitations are explicit: task lifecycle duration includes waiting; unfinished spans have no inferred end time; message timestamps record queue creation, not delivery acceptance; legacy tasks without trace links retain their persisted event/approval/message records. Mobile evidence requires an exclusive task trace association and a matching run request; neither conversation IDs nor temporal proximity establish ownership.
