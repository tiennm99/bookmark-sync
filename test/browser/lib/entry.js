/* Runs one scenario inside the container: `node entry.js <scenario name>`. */
import { mkdir } from 'node:fs/promises';
import { createHarness } from './harness.js';

const scenario = process.argv[2];
const env = process.env;
const missing = ['BSYNC_LIVE_URL', 'BSYNC_LIVE_TOKEN', 'BSYNC_LIVE_PREFIX'].filter((name) => !env[name]);
if (!scenario || missing.length) {
  console.error(`usage: node entry.js <scenario>; missing: ${missing.join(', ') || 'the scenario'}`);
  process.exit(2);
}
await mkdir(env.HOME, { recursive: true });

const h = createHarness({
  scenario, url: env.BSYNC_LIVE_URL, token: env.BSYNC_LIVE_TOKEN, prefix: env.BSYNC_LIVE_PREFIX, out: '/out',
});

let ending = false;
async function end(error) {
  if (ending) return;
  ending = true;
  process.exit((await h.finish(error)) ? 0 : 1);
}

const minutes = Number(env.BSYNC_E2E_TIMEOUT_MINUTES) || 15;
setTimeout(() => void end(new Error(`the scenario took longer than ${minutes} minutes`)), minutes * 60_000);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void end(new Error(`stopped by ${signal}`)));
process.on('unhandledRejection', (error) => void end(error));

try {
  const { default: run } = await import(`../scenarios/${scenario}.js`);
  await run(h);
  await end();
} catch (error) {
  await end(error);
}
