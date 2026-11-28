# Pending Task Watcher

A read-only watcher that runs in Docker. Every 5 seconds it prints the `action` of the first task in `tasks.json` (in file order) whose `status` is exactly `pending`. It never changes `tasks.json`. See [specifications.md](specifications.md).

## Run (Docker only)

From this folder:

```sh
# Start (builds the image; first result appears immediately)
docker compose up --build -d

# Watch the output live (Ctrl+C stops following, not the watcher)
docker compose logs -f watcher

# Edit tasks.json on the host with any editor. The next line (≤ 5 s) reflects it.
# No restart, no rebuild.

# Stop (exits with code 0 within 10 s)
docker compose down
```

To run in the foreground instead: `docker compose up --build`, then press Ctrl+C to stop.

### Output

One line per cycle on standard output, prefixed with an ISO-8601 UTC timestamp:

| Situation | Line |
|---|---|
| First pending task found | `2026-11-28T10:22:28.360Z next action: sync_database` |
| Nothing pending | `… no pending task` |
| File missing | `… error: tasks.json not found` |
| File unreadable | `… error: cannot read tasks.json (EACCES)` |
| Invalid JSON | `… error: tasks.json is not valid JSON (<parser message>)` |
| Not a list | `… error: tasks.json must contain a list of tasks` |
| First pending task has no action | `… error: first pending task (id 1) has no action` |

After an error the watcher keeps running and goes back to normal output once the file is fixed. A file saved without an atomic write can be caught half-written, which gives one "not valid JSON" line before the next cycle recovers.

## Traceability

| Criterion | Code ([watcher.js](watcher.js)) | Demo step |
|---|---|---|
| AC1.1 shows `sync_database` only | `describe()` prints only the matched task's action | Start with the shipped `tasks.json` and check for `next action: sync_database` |
| AC1.2 file order, not lowest id | `findIndex` over the array in file order | Put a pending task with `id` 7 before one with `id` 2 and check that id 7's action is shown |
| AC1.3 / A2 nothing pending | `no pending task` branch | Set every status to `done` (or `Pending`) and check the message, with the watcher still running |
| Business rule: exact `pending` only | `t.status === 'pending'` (case-sensitive) | `Pending` gives `no pending task` |
| AC2.1 / A1 every ~5 s, first at once | `cycle()` at start, then `setInterval(cycle, 5000)`, printing every cycle | `docker compose logs --since <t0>` after 60 s and count 12 ± 1 lines |
| AC2.2 live edit | `readFileSync` on every cycle (no cache, no file events); folder bind mount | Change the first pending task to `done` and check the next line |
| AC3.1 / A3 bad file | Every failure becomes a message; no skipping past a pending task without an action | Delete, break, and remove `action`, then restore, and check that the watcher recovers |
| AC4.1 output as it happens | `console.log` per cycle to stdout; exec-form `CMD` | `docker compose logs -f watcher` |
| AC4.2 stop ≤ 10 s, no error | `SIGTERM`/`SIGINT` handlers clear the timer and `exit(0)` | `docker compose stop` and check `Exited (0)` within a second |
| Read-only | Code only reads; compose mount is `read_only: true` | `docker compose exec watcher touch /data/x` gives "Read-only file system"; `tasks.json` checksum unchanged |

## Internal decisions

- **Files:** `watcher.js` (all logic), `package.json` (`"type": "module"`, no dependencies), `Dockerfile`, `docker-compose.yml`, `.dockerignore` (an allow-list, so only `package.json` and `watcher.js` go into the build context).
- **Image:** `node:26-alpine` (current LTS), non-root `node` user, no `npm install`, started with `node /app/watcher.js` in exec form. The working directory is `/data`, and the watcher reads `tasks.json` relative to it.
- **Mount:** the project folder is bind-mounted read-only at `/data`, not `tasks.json` alone. A single-file bind mount pins the file's inode, so editors that save by replacing the file, or deleting and recreating it, would not be seen inside the container (AC2.2, AC3.1). Mounting the folder avoids that. Because it is read-only, the watcher still cannot change anything.
- **"No action":** a missing, `null`, empty or non-string `action` is reported as "has no action".
- **Non-object entries** in the list (for example `null`) are treated as not pending.
- **Locally without Docker** (optional): run `node watcher.js` from this folder (Node.js 26+).
