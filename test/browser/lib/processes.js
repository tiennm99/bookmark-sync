/* Child processes, waiting, and the virtual display each device gets. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls until `fn` returns a truthy value and returns that value.
 * @param {() => unknown} fn
 * @param {{timeout?: number, every?: number, what?: string}} [options]
 * @returns {Promise<unknown>}
 */
export async function waitFor(fn, { timeout = 30_000, every = 250, what = 'the condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out after ${timeout} ms waiting for ${what}`);
    await sleep(every);
  }
}

/* The environment without the credentials: the browsers do not need them there. */
function browserEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BSYNC_')));
}

/* Runs a command to its end and returns its stdout and exit code. */
export async function run(command, args, env = browserEnv()) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const [code] = await once(child, 'close');
  return { code, out: out.trim() };
}

/* Starts a long-running program and passes each output line to `onLine`. */
export function start(command, args, env, onLine = () => {}) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('error', (error) => onLine(`${command}: ${error.message}`));
  for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', onLine);
  return child;
}

/* Ends a program with `signal`, or SIGKILL if it is still there after `grace` ms. */
export async function stop(child, signal = 'SIGTERM', grace = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (signal) child.kill(signal);
  const timer = setTimeout(() => child.kill('SIGKILL'), grace);
  await exited;
  clearTimeout(timer);
}

/* An X display with a window manager. Each device has its own, so key presses reach only that device. */
export async function startDisplay() {
  const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x1000x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  });
  const [data] = await once(xvfb.stdio[3], 'data');
  const env = { ...browserEnv(), DISPLAY: `:${String(data).trim()}` };
  const wm = start('openbox', [], env);
  return {
    env,
    xdotool: async (...args) => (await run('xdotool', args, env)).out,
    async close() {
      await stop(wm);
      await stop(xvfb);
    },
  };
}
