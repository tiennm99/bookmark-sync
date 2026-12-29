import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { publishChrome } from '../scripts/publish-chrome.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const account = {
  client_email: 'publisher@example.com',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  private_key_id: 'key-1',
};
const revision = (state, crxVersion) => ({ state, distributionChannels: [{ deployPercentage: 100, crxVersion }] });

/**
 * A store that answers each kind of call from a queue; the last answer repeats.
 * @param {Record<string, unknown[]>} answers
 * @returns {{fetchFn: typeof fetch, calls: string[]}}
 */
function fakeStore(answers) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const kind = url.endsWith('/token') ? 'token' : url.split(':').at(-1);
    calls.push(kind);
    if (kind !== 'token') expect(init.headers.Authorization).toBe('Bearer access');
    const queue = answers[kind] ?? [{ access_token: 'access' }];
    const answer = queue.length > 1 ? queue.shift() : queue[0];
    return answer instanceof Response ? answer : Response.json(answer);
  };
  return { fetchFn, calls };
}
const run = (store) => publishChrome({
  account, publisherId: 'pub', version: '0.2.0', zip: new Uint8Array([1]), fetchFn: store.fetchFn, pollMs: 0,
});
const published = { publishedItemRevisionStatus: revision('PUBLISHED', '0.1.1') };

describe('publishChrome', () => {
  it('uploads and submits a new version', async () => {
    const store = fakeStore({
      fetchStatus: [published], upload: [{ uploadState: 'SUCCEEDED' }], publish: [{ state: 'PENDING_REVIEW' }],
    });
    expect(await run(store)).toBe('0.2.0 submitted: PENDING_REVIEW');
    expect(store.calls).toEqual(['token', 'fetchStatus', 'upload', 'publish']);
  });

  it('waits for an upload the store processes later', async () => {
    const store = fakeStore({
      fetchStatus: [published, { lastAsyncUploadState: 'IN_PROGRESS' }, { lastAsyncUploadState: 'SUCCEEDED' }],
      upload: [{ uploadState: 'IN_PROGRESS' }],
      publish: [{ state: 'PENDING_REVIEW' }],
    });
    await run(store);
    expect(store.calls).toEqual(['token', 'fetchStatus', 'upload', 'fetchStatus', 'fetchStatus', 'publish']);
  });

  it('does not upload a version that is already in review', async () => {
    const store = fakeStore({
      fetchStatus: [{ ...published, submittedItemRevisionStatus: revision('PENDING_REVIEW', '0.2.0') }],
    });
    expect(await run(store)).toBe('0.2.0 is already in the store: PENDING_REVIEW');
    expect(store.calls).toEqual(['token', 'fetchStatus']);
  });

  it('does not publish after a failed upload', async () => {
    const store = fakeStore({ fetchStatus: [published], upload: [{ uploadState: 'FAILED' }] });
    await expect(run(store)).rejects.toThrow('upload ended as FAILED');
    expect(store.calls).not.toContain('publish');
  });

  it('reports the message of a refused call', async () => {
    const store = fakeStore({ fetchStatus: [published], upload: [new Response('version too low', { status: 400 })] });
    await expect(run(store)).rejects.toThrow('upload failed (HTTP 400): version too low');
  });
});
