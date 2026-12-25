/* Runs acl-protocol-live.js, which `npm test` does not pick up. */
export default { test: { include: ['test/browser/acl-protocol-live.js'], testTimeout: 60_000, hookTimeout: 60_000 } };
