// Runs the real containers from docker-compose.yml with the simulated Gemini and Langfuse, as a Compose project
// with its own port and volumes.
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { freePort, post, waitFor, WORKER_SETTINGS } from './helpers.js';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FILES = ['-f', 'docker-compose.yml', '-f', 'test/docker-compose.simulated-gemini.yml'];

export async function composeProject(name) {
  const port = await freePort();
  // These take precedence over the values in .env, so no real key is used.
  const env = { ...process.env, ...WORKER_SETTINGS, LANGFUSE_BASE_URL: 'http://fake-gemini:8080', MODE: '', PORT: String(port) };
  async function compose(args, extraEnv) {
    const { stdout } = await run('docker', ['compose', '-p', name, ...FILES, ...args], {
      cwd: ROOT, env: { ...env, ...extraEnv }, maxBuffer: 50_000_000,
    });
    return stdout;
  }
  const logs = (service) => compose(['logs', '--no-log-prefix', service]);
  const send = (notification) =>
    post(`http://127.0.0.1:${port}`, JSON.stringify(notification)).then((res) => res.status, () => 0);
  const containerId = async (service) => (await compose(['ps', '-aq', service])).trim();
  return {
    port,
    compose,
    logs,
    send,
    accepted: (notification) => waitFor(async () => (await send(notification)) === 200, '200 OK', 30_000),
    async receiptIdOf(transactionId) {
      const line = (await logs('webhook')).split('\n').findLast((l) => l.includes('outcome=received') && l.includes(`"${transactionId}"`));
      return line.match(/receiptId=(\S+)/)[1];
    },
    async inspect(service, format) {
      return JSON.parse((await run('docker', ['inspect', '-f', `{{json ${format}}}`, await containerId(service)])).stdout);
    },
    sql: async (query) => (await compose(['exec', '-T', 'postgres', 'psql', '-U', 'megashop', '-qtAc', query])).trim(),
    // What the simulated Langfuse received: 'records' or 'scores'.
    langfuse: async (what) =>
      JSON.parse(await compose(['exec', '-T', 'fake-gemini', 'wget', '-qO-', `http://127.0.0.1:8080/${what}`])),
    // Connects to a container's terminal like `docker compose attach`, which itself needs a terminal.
    async attach(service) {
      const { stdout } = await run('docker', ['context', 'inspect', '-f', '{{.Endpoints.docker.Host}}']);
      const req = request({
        socketPath: stdout.trim().replace('unix://', ''),
        method: 'POST',
        path: `/containers/${await containerId(service)}/attach?stream=1&stdin=1&stdout=1`,
        headers: { connection: 'Upgrade', upgrade: 'tcp' },
      });
      req.end();
      const [, socket] = await once(req, 'upgrade');
      const terminal = {
        output: '',
        type: (text) => socket.write(text),
        disconnect: () => socket.destroy(),
      };
      socket.on('error', () => {}).setEncoding('utf8').on('data', (chunk) => (terminal.output += chunk));
      return terminal;
    },
  };
}
