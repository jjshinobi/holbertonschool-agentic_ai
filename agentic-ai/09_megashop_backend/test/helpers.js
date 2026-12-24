// Runs the real server as a separate process and captures its console, as an operator would see it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
export const PATH = '/webhooks/payments';

// With --test-force-exit, a failed test cannot leave its server behind or hang the run.
const children = [];
process.once('exit', () => children.forEach((child) => child.kill('SIGKILL')));

export function spawnServer(env = {}) {
  // Only these variables are set: in particular no AI or Langfuse settings (C6).
  const child = spawn(process.execPath, [SERVER], { env: { PORT: '0', ...env } });
  children.push(child);
  const output = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk) => (output.stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output.stderr += chunk));
  return { child, output, closed: once(child, 'close') };
}

export async function startServer() {
  const server = spawnServer();
  while (!/Listening on port \d+\n/.test(server.output.stdout)) {
    await Promise.race([
      once(server.child.stdout, 'data'),
      server.closed.then(() => {
        throw new Error(`server did not start: ${server.output.stderr}`);
      }),
    ]);
  }
  const port = Number(server.output.stdout.match(/Listening on port (\d+)/)[1]);
  return {
    ...server,
    port,
    url: `http://127.0.0.1:${port}`,
    // Stops the server and returns every trace line it wrote.
    async stop(signal = 'SIGTERM') {
      server.child.kill(signal);
      await server.closed;
      return server.output.stdout.split('\n').filter((line) => line.startsWith('time='));
    },
  };
}

export function post(url, body, headers = { 'content-type': 'application/json' }) {
  return fetch(url + PATH, { method: 'POST', headers, body });
}
