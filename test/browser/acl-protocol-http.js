/*
 * Upstash REST behaviour the extension depends on, seen from Node.
 *
 *   node .tmp/upstash-e2e/with-upstash.mjs node test/browser/acl-protocol-http.js [acl|session|cors|billing|size]...
 *
 * Prints every status and reply shape. Keys live under one random sub-prefix and are deleted by name.
 * `billing` needs .tmp/upstash-e2e/admin.mjs, which reads the command counter with the Standard token.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRedisClient } from '../../src/core/redis-rest.js';
import { headKey, metaKey, devicesKey, snapKey } from '../../src/core/keys.js';
import { bm, device, tree } from '../sync-helpers.js';

const { BSYNC_LIVE_URL, BSYNC_LIVE_TOKEN: TOKEN, BSYNC_LIVE_PREFIX: BASE } = process.env;
if (!BSYNC_LIVE_URL || !TOKEN || !BASE) throw new Error('BSYNC_LIVE_URL, BSYNC_LIVE_TOKEN and BSYNC_LIVE_PREFIX are needed');
const URL_ = BSYNC_LIVE_URL.replace(/\/+$/, '');
const P = `${BASE}acl-protocol-${randomBytes(4).toString('hex')}:`;
const OUTSIDE = `outside-the-prefix:${randomBytes(6).toString('hex')}`;
const ORIGIN = 'https://app.example.com';
const used = new Set();
const key = (name) => {
  used.add(P + name);
  return P + name;
};
const show = (label, value) => console.log(`${label}\n    ${JSON.stringify(value)}`);
let failures = 0;
function check(label, pass, detail) {
  if (!pass) failures += 1;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${label}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
}

async function raw(path, commands, { token = TOKEN, headers = {} } = {}) {
  const res = await fetch(`${URL_}/${path}`, {
    method: 'POST',
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(commands),
  });
  const text = await res.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch { /* shown as text */ }
  return { status: res.status, body, headers: res.headers, length: text.length };
}
const client = createRedisClient({ endpoint: URL_, token: TOKEN });
const classify = (promise) => promise.then(
  (replies) => replies.map((r) => (r.ok ? { ok: r.value } : { kind: r.error.kind })),
  (e) => ({ thrown: e.kind, status: e.status, replyKind: e.replyKind, command: e.command, key: e.key }),
);

const DENIED = {
  'command KEYS': ['KEYS', `${P}*`],
  'command STRLEN on an allowed key': ['STRLEN', `${P}none`],
  'key, GET': ['GET', OUTSIDE],
  'key, SET': ['SET', OUTSIDE, '1'],
  'key, ZADD': ['ZADD', OUTSIDE, 'GT', 'CH', 1, 'h'],
  'key, HSET': ['HSET', OUTSIDE, 'a', '1'],
  'key, second of EXISTS': ['EXISTS', `${P}none`, OUTSIDE],
  'key, second of DEL': ['DEL', `${P}none`, OUTSIDE],
};

async function acl() {
  for (const [name, denied] of Object.entries(DENIED)) {
    const [a, b] = [key('before'), key('after')];
    const batch = [['SET', a, '1'], denied, ['SET', b, '1']];
    const pipe = await raw('pipeline', batch);
    show(`/pipeline, denied ${name}: HTTP ${pipe.status}`, pipe.body);
    check('  per-command NOPERM, neighbours run', pipe.status === 200 && pipe.body[0]?.result === 'OK'
      && /^NOPERM/.test(pipe.body[1]?.error) && pipe.body[2]?.result === 'OK');
    show('  client', await classify(client.pipeline([denied])));
    await raw('pipeline', [['DEL', a, b]]);

    const tx = await raw('multi-exec', batch);
    show(`/multi-exec, denied ${name}: HTTP ${tx.status}`, tx.body);
    const ran = (await raw('pipeline', [['EXISTS', a, b]])).body[0].result;
    check('  nothing of the transaction ran', ran === 0, { keysWritten: ran });
    const kind = await classify(client.multiExec(batch));
    show('  client', kind);
    check('  client classifies it as an aborted NOPERM', kind.thrown === 'aborted' && kind.replyKind === 'noperm');
    await raw('pipeline', [['DEL', a, b]]);
  }
  const s = key('string');
  const wrong = await raw('multi-exec', [['SET', s, 'x'], ['ZSCORE', s, 'h'], ['GET', s]]);
  show(`/multi-exec, WRONGTYPE while it runs: HTTP ${wrong.status}`, wrong.body);
  const syntax = await raw('multi-exec', [['SET', s, 'y'], ['SET', s]]);
  show(`/multi-exec, wrong argument count: HTTP ${syntax.status}`, syntax.body);
  const single = await raw('', ['GET', OUTSIDE]);
  show(`single command, denied key: HTTP ${single.status}`, single.body);
  const damaged = `${TOKEN.slice(0, -4)}${[...TOKEN.slice(-4)].reverse().join('')}x`;
  for (const [name, token] of [['made-up', 'not-the-token'], ['damaged', damaged], ['missing', null]]) {
    for (const path of ['pipeline', 'multi-exec']) {
      const res = await raw(path, [['PING']], { token });
      check(`/${path}, ${name} token: HTTP ${res.status}`, res.status === 401,
        JSON.stringify(res.body).replaceAll(damaged, '<token>').replaceAll(TOKEN, '<token>'));
    }
  }
  for (const mode of ['pipeline', 'multiExec']) {
    show(`client.${mode}, made-up token`, await classify(createRedisClient({ endpoint: URL_, token: 'not-the-token' })[mode]([['PING']])));
  }
}

/*
 * A client whose user lacks some commands. The real ACL cannot be changed from here, so each missing
 * command is sent as a denied one with the same key and shape, and Upstash itself refuses it.
 */
const STAND_IN = {
  SET: ([, k, value]) => ['GETSET', k, value],
  ZADD: ([, k]) => ['ZINCRBY', k, 1, 'h'],
  DEL: ([, ...keys]) => ['UNLINK', ...keys],
};
function without(commands, sent = []) {
  return createRedisClient({
    endpoint: URL_,
    token: TOKEN,
    fetch: async (url, init) => {
      const list = JSON.parse(init.body).map((c) => (commands.includes(c[0]) ? STAND_IN[c[0]](c) : c));
      const res = await fetch(url, { ...init, body: JSON.stringify(list) });
      const text = await res.text();
      const entry = { path: url.split('/').at(-1), commands: list.map((c) => c[0]), status: res.status };
      sent.push(entry);
      if (entry.path === 'multi-exec') entry.reply = text;
      return new Response(text, { status: res.status });
    },
  });
}
/* A profile of its own whose keys, up to version `top`, are deleted at the end. */
function profile(label, top = 20) {
  const p = `${P.slice(0, -1)}-${label}:`;
  for (const k of [metaKey, headKey, devicesKey]) used.add(k(p));
  for (let v = 1; v <= top; v += 1) used.add(snapKey(p, v));
  return p;
}
const short = ({ status, stop, v, message, detail }) => ({ status, stop, v, message, kind: detail?.kind, command: detail?.command });
const onServer = async (p, versions) => {
  const [head, ...snaps] = (await raw('pipeline', [['ZSCORE', headKey(p), 'h'], ...versions.map((v) => ['EXISTS', snapKey(p, v)])])).body;
  return { head: head.result, snapshots: versions.filter((_, i) => snaps[i].result === 1) };
};

/* What the session makes of real refusals. */
async function session() {
  const initial = tree({ other: [bm('a', 'A')] });
  const outside = await device(client, { prefix: `${OUTSIDE}:`, initial }).run();
  show('session, prefix outside the pattern', outside);
  check('stops with noperm', outside.stop === 'noperm' && outside.detail.command === 'GET');
  const bad = await device(createRedisClient({ endpoint: URL_, token: 'not-the-token' }), { prefix: P, initial }).run();
  show('session, wrong token', bad);
  check('stops with auth', bad.stop === 'auth');

  // An existing profile at v1 with a healthy witness; then a device whose user lacks a command edits it.
  for (const missing of [['ZADD'], ['SET'], ['SET', 'ZADD', 'DEL']]) {
    const name = missing.join('+');
    const p = profile(`no-${name.toLowerCase().replaceAll('+', '-')}`);
    const healthy = device(client, { name: 'healthy', prefix: p, initial });
    const sent = [];
    const parts = { pipeline: client.pipeline, multiExec: client.multiExec };
    const limited = device({ pipeline: (c) => parts.pipeline(c), multiExec: (c) => parts.multiExec(c) }, { name: 'limited', prefix: p });
    const first = [await healthy.run(), await limited.run()];
    check(`user without ${name}: both devices start in sync at v1`, first[0].status === 'pushed' && first[1].status === 'pulled' && first[1].v === 1);
    Object.assign(parts, without(missing, sent));
    limited.edit((roots) => roots.other.push(bm('b', 'B')));
    for (let i = 1; i <= 3; i += 1) {
      const res = await limited.run();
      show(`  limited device, run ${i}`, { ...short(res), server: await onServer(p, [1, 2, 3]) });
      if (i === 1) {
        show('  commit request and reply', sent.find((e) => e.path === 'multi-exec'));
        check('  stops with noperm', res.stop === 'noperm');
      }
    }
    const server = await onServer(p, [1, 2, 3]);
    check('  the head still points at a stored snapshot', server.snapshots.includes(Number(server.head)), server);
    healthy.edit((roots) => roots.other.push(bm('c', 'C')));
    const after = await healthy.run();
    show('  healthy device, next sync with an edit', short(after));
    show('  healthy device, one more sync', short(await healthy.run()));
    check('  the healthy device can still sync', after.status === 'pushed', { stop: after.stop });
    if (after.status === 'stopped') {
      // What "Replace remote with local" does: a first sync that keeps the local tree.
      Object.assign(healthy.state, { base: null, lastV: 0 });
      const replaced = await healthy.run({ firstSync: 'replace-remote' });
      show('  healthy device, replace remote with local', short(replaced));
      check('  replacing the remote repairs the profile', replaced.status === 'pushed');
    }
  }

  // DEL is first sent when version 11 prunes version 1.
  const p = profile('no-del');
  const d = device(without(['DEL']), { prefix: p, initial });
  const runs = [short(await d.run())];
  for (let i = 0; i < 11; i += 1) {
    d.edit((roots) => roots.other.push(bm(`e${i}`, `E${i}`)));
    runs.push(short(await d.run()));
  }
  const first = runs.find((r) => r.status === 'stopped');
  show('user without DEL: first stop', first);
  show('  later runs', runs.slice(runs.indexOf(first) + 1));
  show('  server', await onServer(p, Array.from({ length: 13 }, (_, i) => i + 1)));
  check('user without DEL stops with noperm', first?.stop === 'noperm');

  // The key of the write is refused, as with a read-only key pattern (%R~).
  const q = profile('key');
  const start = device(client, { prefix: q, initial });
  await start.run();
  const parts = {
    pipeline: client.pipeline,
    multiExec: (c) => client.multiExec(c.map((x) => (x[0] === 'SET' ? ['SET', OUTSIDE, ...x.slice(2)] : x))),
  };
  start.client.redis = parts;
  start.edit((roots) => roots.other.push(bm('b', 'B')));
  const res = await start.run();
  show('snapshot key refused inside the commit transaction', { ...short(res), server: await onServer(q, [1, 2]) });
  check('stops with noperm, not a backoff', res.stop === 'noperm');
}

async function cors() {
  const pick = (h) => Object.fromEntries([...h].filter(([k]) => k.startsWith('access-control') || k === 'vary'));
  for (const path of ['pipeline', 'multi-exec']) {
    const pre = await fetch(`${URL_}/${path}`, {
      method: 'OPTIONS',
      headers: { 'Origin': ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    const h = pick(pre.headers);
    show(`OPTIONS /${path}: HTTP ${pre.status}`, h);
    check('  preflight allows the origin, POST and both headers', pre.ok && ['*', ORIGIN].includes(h['access-control-allow-origin'])
      && /POST|\*/.test(h['access-control-allow-methods']) && /authorization/i.test(h['access-control-allow-headers'])
      && /content-type/i.test(h['access-control-allow-headers']));
    for (const [name, token] of [['valid', TOKEN], ['wrong', 'not-the-token']]) {
      const res = await raw(path, [['PING']], { token, headers: { Origin: ORIGIN } });
      show(`POST /${path}, ${name} token: HTTP ${res.status}`, pick(res.headers));
      check('  reply is readable cross-origin', ['*', ORIGIN].includes(res.headers.get('access-control-allow-origin')));
    }
  }
}

/* INFO is answered by more than one node, each with its own counter, so each sample asks several times. */
function counters() {
  const admin = fileURLToPath(new URL('../../.tmp/upstash-e2e/admin.mjs', import.meta.url));
  return Array.from({ length: 8 }, () => {
    const out = execFileSync(process.execPath, [admin, 'counter'], { encoding: 'utf8' });
    return Number(/total_commands_processed:(\d+)/.exec(out)[1]);
  });
}

async function billing() {
  const none = key('none');
  const list = (n) => Array.from({ length: n }, () => ['EXISTS', none]);
  const cases = [
    ['nothing (control)', async () => {}],
    ['1 pipeline of 400', () => raw('pipeline', list(400))],
    ['1 multi-exec of 400', () => raw('multi-exec', list(400))],
    ['nothing (control)', async () => {}],
    ['200 multi-exec of 1', async () => {
      for (let i = 0; i < 20; i += 1) await Promise.all(Array.from({ length: 10 }, () => raw('multi-exec', list(1))));
    }],
    ['nothing (control)', async () => {}],
  ];
  show('counter before', counters());
  for (const [name, run] of cases) {
    const res = await run();
    await new Promise((resolve) => { setTimeout(resolve, 5000); });
    show(`counter after ${name}${res ? ` (HTTP ${res.status}, ${res.body.length} replies)` : ''}`, counters());
  }
}

async function size() {
  const k = key('big');
  // Random text, so that compression cannot shrink it much.
  const value = randomBytes(750_000).toString('base64');
  check('SET of 1,000,000 characters', (await raw('pipeline', [['SET', k, value]])).body[0].result === 'OK');
  for (const [path, n] of [['pipeline', 2], ['pipeline', 5], ['pipeline', 9], ['pipeline', 12], ['multi-exec', 9], ['multi-exec', 12]]) {
    const begin = Date.now();
    const res = await raw(path, Array.from({ length: n }, () => ['GET', k]), { headers: { 'Accept-Encoding': 'identity' } });
    const whole = Array.isArray(res.body) && res.body.length === n && res.body.every((r) => r.result === value);
    check(`/${path} GET x${n}`, whole, {
      status: res.status, characters: res.length, contentLength: res.headers.get('content-length'),
      encoding: res.headers.get('content-encoding'), ms: Date.now() - begin,
      ...(whole || !Array.isArray(res.body) ? {} : { replies: res.body.map((r) => (r.result === value ? 'whole' : JSON.stringify(r).slice(0, 200))) }),
    });
  }
}

const GROUPS = { acl, session, cors, billing, size };
const wanted = process.argv.slice(2);
try {
  for (const name of wanted.length ? wanted : Object.keys(GROUPS)) {
    console.log(`\n== ${name}`);
    await GROUPS[name]();
  }
} finally {
  if (used.size) {
    const [, left] = (await raw('pipeline', [['DEL', ...used], ['EXISTS', ...used]])).body;
    check('cleanup: no key left', left.result === 0);
  }
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exitCode = failures ? 1 : 0;
