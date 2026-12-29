/**
 * Uploads a built zip to the Chrome Web Store and submits it for review.
 * Usage: node scripts/publish-chrome.js <zip>
 * Needs CHROME_WEB_STORE_PUBLISHER_ID and CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON
 * (the service account's key file, as JSON). Never prints a credential.
 */
import { createSign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ITEM_ID = 'clinecgegnpfhlieckjfhmnadpfhaadn';
const API = 'https://chromewebstore.googleapis.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/chromewebstore';
const POLL_MS = 5000;
const POLL_LIMIT = 60;

/**
 * Calls a JSON endpoint and throws with the server's message on an error.
 * @param {typeof fetch} fetchFn
 * @param {string} what Name of the step, for the error message.
 * @param {string} url
 * @param {object} [init]
 * @returns {Promise<Record<string, unknown>>}
 */
async function call(fetchFn, what, url, init) {
  const res = await fetchFn(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status}): ${text}`);
  return JSON.parse(text);
}

/**
 * Exchanges the service account's key for a short-lived access token.
 * @param {{client_email: string, private_key: string, private_key_id: string}} account
 * @param {typeof fetch} fetchFn
 * @returns {Promise<string>}
 */
async function accessToken(account, fetchFn) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const claims = { iss: account.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 600 };
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT', kid: account.private_key_id })}.${encode(claims)}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url');
  const { access_token: token } = await call(fetchFn, 'sign-in', TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`,
    }),
  });
  return token;
}

/**
 * Uploads `zip` and submits it for review. Does nothing when the store already
 * has `version` published or in review, so a rerun is safe.
 * @param {object} options
 * @param {{client_email: string, private_key: string, private_key_id: string}} options.account
 * @param {string} options.publisherId
 * @param {string} options.version
 * @param {Uint8Array} options.zip
 * @param {typeof fetch} [options.fetchFn]
 * @param {number} [options.pollMs]
 * @returns {Promise<string>} What happened.
 */
export async function publishChrome({ account, publisherId, version, zip, fetchFn = fetch, pollMs = POLL_MS }) {
  const headers = { Authorization: `Bearer ${await accessToken(account, fetchFn)}` };
  const item = `v2/publishers/${publisherId}/items/${ITEM_ID}`;
  const status = () => call(fetchFn, 'status', `${API}/${item}:fetchStatus`, { headers });

  const before = await status();
  for (const revision of [before.submittedItemRevisionStatus, before.publishedItemRevisionStatus]) {
    const live = ['PENDING_REVIEW', 'STAGED', 'PUBLISHED', 'PUBLISHED_TO_TESTERS'].includes(revision?.state);
    if (live && revision.distributionChannels?.some((channel) => channel.crxVersion === version)) {
      return `${version} is already in the store: ${revision.state}`;
    }
  }

  const upload = await call(fetchFn, 'upload', `${API}/upload/${item}:upload`, { method: 'POST', headers, body: zip });
  let state = upload.uploadState;
  for (let i = 0; /IN_PROGRESS$/.test(state) && i < POLL_LIMIT; i++) {
    await new Promise((resolve) => { setTimeout(resolve, pollMs); });
    state = (await status()).lastAsyncUploadState;
  }
  if (state !== 'SUCCEEDED') throw new Error(`upload ended as ${state}`);

  const result = await call(fetchFn, 'publish', `${API}/${item}:publish`, { method: 'POST', headers });
  return `${version} submitted: ${result.state}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { CHROME_WEB_STORE_PUBLISHER_ID: publisherId, CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON: json } = process.env;
  const file = process.argv[2];
  if (!file || !publisherId || !json) {
    console.error('usage: node scripts/publish-chrome.js <zip>, with CHROME_WEB_STORE_PUBLISHER_ID and '
      + 'CHROME_WEB_STORE_SERVICE_ACCOUNT_JSON set');
    process.exit(1);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  console.log(await publishChrome({ account: JSON.parse(json), publisherId, version, zip: await readFile(file) }));
}
