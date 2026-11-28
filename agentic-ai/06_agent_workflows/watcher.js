// Pending Task Watcher: every 5 seconds, print the action of the first task
// in ./tasks.json (file order) whose status is exactly "pending".
// Read-only: the file is only ever opened for reading.
import { readFileSync } from 'node:fs';

const TASKS_FILE = 'tasks.json'; // resolved against the working directory
const INTERVAL_MS = 5000;

function describe() {
  let text;
  try {
    text = readFileSync(TASKS_FILE, 'utf8'); // fresh read every cycle, no cache
  } catch (err) {
    if (err.code === 'ENOENT') return 'error: tasks.json not found';
    return `error: cannot read tasks.json (${err.code ?? err.message})`;
  }

  let tasks;
  try {
    tasks = JSON.parse(text);
  } catch (err) {
    return `error: tasks.json is not valid JSON (${err.message})`;
  }
  if (!Array.isArray(tasks)) return 'error: tasks.json must contain a list of tasks';

  // First in file order; exact, case-sensitive "pending" only.
  const index = tasks.findIndex((t) => t !== null && typeof t === 'object' && t.status === 'pending');
  if (index === -1) return 'no pending task';

  const task = tasks[index];
  if (typeof task.action !== 'string' || task.action === '') {
    const who = task.id !== undefined ? `id ${JSON.stringify(task.id)}` : `position ${index + 1}`;
    return `error: first pending task (${who}) has no action`;
  }
  return `next action: ${task.action}`;
}

function cycle() {
  let line;
  try {
    line = describe();
  } catch (err) {
    line = `error: unexpected problem (${err.message})`;
  }
  console.log(`${new Date().toISOString()} ${line}`);
}

cycle(); // first result immediately (A1)
const timer = setInterval(cycle, INTERVAL_MS);

function stop() {
  clearInterval(timer);
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
