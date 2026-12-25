/*
 * Runs browser scenarios in the container, one after another.
 *
 *   BSYNC_LIVE_URL=... BSYNC_LIVE_TOKEN=... BSYNC_LIVE_PREFIX=... \
 *     node test/browser/run.js [--build] <scenario name or file>...
 *
 * The token must belong to an ACL user limited to BSYNC_LIVE_PREFIX (docs/access-control.md).
 * `--build` rebuilds the image, needed after a change to src/, ui/ or the Dockerfile; a missing image is
 * built anyway. Scenarios and lib/ are mounted, so a change there needs no build. Logs, reports and
 * screenshots go to BSYNC_E2E_OUT, by default .tmp/upstash-e2e/out in the repo.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IMAGE = 'bookmark-sync-e2e';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const out = path.resolve(process.env.BSYNC_E2E_OUT || path.join(root, '.tmp/upstash-e2e/out'));

const docker = (args, stdio = 'inherit') => spawnSync('docker', args, { stdio }).status ?? 1;

const args = process.argv.slice(2);
const build = args.includes('--build');
const scenarios = args.filter((a) => a !== '--build').map((a) => path.basename(a, '.js'));
const missing = ['BSYNC_LIVE_URL', 'BSYNC_LIVE_TOKEN', 'BSYNC_LIVE_PREFIX'].filter((name) => !process.env[name]);
const unknown = scenarios.filter((s) => !existsSync(path.join(here, 'scenarios', `${s}.js`)));
if ((!build && scenarios.length === 0) || unknown.length || (scenarios.length && missing.length)) {
  console.error('usage: node test/browser/run.js [--build] <scenario>...');
  if (unknown.length) console.error(`no such scenario: ${unknown.join(', ')}`);
  if (scenarios.length && missing.length) console.error(`not set: ${missing.join(', ')}`);
  process.exit(2);
}

if (build || docker(['image', 'inspect', IMAGE], 'ignore') !== 0) {
  const status = docker(['build', '-t', IMAGE, '-f', path.join(here, 'Dockerfile'), root]);
  if (status !== 0) process.exit(status);
}
mkdirSync(out, { recursive: true });

let failed = 0;
for (const scenario of scenarios) {
  const status = docker([
    'run', '--rm', '--init', '--stop-timeout', '60',
    '--name', `${IMAGE}-${scenario}-${randomBytes(3).toString('hex')}`,
    '--label', IMAGE,
    '--shm-size', '1g',
    '--tmpfs', '/tmp:exec,mode=1777',
    // Docker's default profile plus user namespaces, so both browsers keep their sandbox.
    '--security-opt', `seccomp=${path.join(here, 'seccomp.json')}`,
    ...(process.getuid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []),
    // Names only: the values never appear on a command line.
    '-e', 'BSYNC_LIVE_URL', '-e', 'BSYNC_LIVE_TOKEN', '-e', 'BSYNC_LIVE_PREFIX', '-e', 'BSYNC_E2E_TIMEOUT_MINUTES',
    '-v', `${path.join(here, 'lib')}:/work/test/browser/lib:ro`,
    '-v', `${path.join(here, 'scenarios')}:/work/test/browser/scenarios:ro`,
    '-v', `${out}:/out`,
    IMAGE, 'node', '/work/test/browser/lib/entry.js', scenario,
  ]);
  if (status !== 0) failed += 1;
}
process.exit(failed ? 1 : 0);
