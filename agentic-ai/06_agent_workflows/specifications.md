# Specifications: Pending Task Watcher

- **Status:** Validated (revised 2026-11-26)
- **Product Owner:** to be named
- **Implementer:** Development team

## Summary

Build a **read-only** watcher, running under Docker. Every 5 seconds it shows the action of the first task in `tasks.json` whose status is `pending`. It never changes the file. Until someone edits `tasks.json`, it keeps showing the same action, and that is intended.

## Outcome

- **Context:** this is a learning exercise in project `06_agent_workflows`. No external user has asked for it. The user is the developer running the project's agent workflows.
- **Benefit:** the developer sees which task is next without opening `tasks.json`.
- **Success signals:**
  - After `tasks.json` is edited, the new next action appears within one cycle (5 seconds or less).
  - It runs on a machine that has only Docker installed, by following the run instructions.

## Business Rules

- `tasks.json` holds a list of tasks. Each task has an `id`, an `action` and a `status`.
- **"First pending task"** means the first one **in file order** whose status is `pending`. It does not mean the lowest `id`.
- A task counts as pending only if its status is exactly `pending`. `Pending` and `PENDING` don't count.
- The watcher only reads `tasks.json`. It never changes it.

## User Stories and Acceptance Criteria

### S1. Show the next pending action

As a developer, I want to see the action of the first pending task, so that I know what comes next without opening the file.

- **AC1.1:** Given the current `tasks.json`, when the watcher runs, then it shows `sync_database` and nothing from any other task.
- **AC1.2:** Given two pending tasks where the earlier one in the file has a higher `id`, when the watcher runs, then the earlier one in the file is shown.
- **AC1.3:** Given no pending task, when the watcher runs, then it shows a clear "no pending task" message and keeps running. *(Assumption A2)*

### S2. Stay current

As a developer, I want the display to refresh on its own, so that I always see the current state of the queue.

- **AC2.1:** Given the watcher is running, when it is watched for 60 seconds, then a result is shown about every 5 seconds (12 ± 1 times), even if nothing has changed.
- **AC2.2:** Given the watcher is running, when the first pending task's status is changed to `done` in `tasks.json`, then the next result shows the next pending action, with no restart and no rebuild.

### S3. Keep running when the file is wrong

As a developer, I want the watcher to keep running when the file is temporarily wrong, so that one bad edit doesn't silently stop it.

- **AC3.1:** Given `tasks.json` is missing, unreadable, or the first pending task has no action, when a cycle runs, then a readable message explains the problem. The watcher keeps running and returns to normal output once the file is fixed. *(Assumption A3)*

### S4. Run under Docker

As a developer, I want to start the watcher with Docker, so that it runs the same way on any machine with nothing else to install.

- **AC4.1:** Given a machine with only Docker installed, when the run instructions are followed, then each result appears in the container's output as it happens.
- **AC4.2:** Given the watcher is running, when the operator stops it, then it shuts down within 10 seconds with no error.

## Priority (MoSCoW)

- **Must:**
  - **S1–S4.** Together they are the smallest release that delivers the outcome.
- **Should:**
  - **Run instructions in the README.** They are what make AC4.1 checkable by anyone.
- **Could:**
  - **A timestamp on each result.** It helps tell cycles apart.
- **Won't (this release):**
  - **Changing task statuses.** The watcher stays read-only (see the Decision Log).
  - **Running the actions.** That is a different product, with a much higher risk.
  - **Showing results only when they change.** An idle watcher would look the same as a stuck one.
  - **Notifications, several files, a configurable interval, UI or API.** No one has asked for these.

## Assumptions (not yet confirmed by the requester)

- **A1:** the first result appears as soon as the watcher starts, without waiting 5 seconds. *If wrong:* it is a one-line change to AC2.1.
- **A2:** when nothing is pending, a message is shown instead of nothing. *If wrong:* AC1.3 changes, and a silent watcher could look stuck.
- **A3:** when the first pending task has no action, the watcher reports it and doesn't skip to the next pending task, so the data problem stays visible. *If wrong:* AC3.1 changes, and bad data could go unnoticed.

## Open Questions for Engineering (do not block the release)

- Which language or runtime to use? Product has no constraint beyond "runs in Docker".
- Can edits to `tasks.json` reliably be seen within 5 seconds on every developer machine, including macOS? If not, AC2.2 needs a different target.

## Definition of Done

- Every acceptance criterion passes in a live demo on a machine that has only Docker.
- The demo includes editing, deleting and breaking `tasks.json` while the watcher runs, then stopping it.
- `tasks.json` is unchanged at the end of the demo.

## Decision Log

- **Read-only watcher; statuses are never changed**
  - **Date:** 2026-11-26
  - **Decision-maker:** Requester (to be named)
  - **Alternatives rejected:** marking the displayed task as `done`. It adds scope and risk nobody asked for.
- **A result shown every cycle**
  - **Date:** 2026-11-26
  - **Decision-maker:** Requester (to be named)
  - **Alternatives rejected:** showing results only when they change. An idle watcher would look the same as a stuck one.
- **Edits to `tasks.json` seen live, without a rebuild**
  - **Date:** 2026-11-26
  - **Decision-maker:** Requester (to be named)
  - **Alternatives rejected:** rebuilding after every edit. That would break the success signal.
