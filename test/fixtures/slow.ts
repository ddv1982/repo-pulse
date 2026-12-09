/**
 * Options for a test that `npm run test:fast` leaves out: real processes, locks, or large database upgrades. npm names
 * the running script in `npm_lifecycle_event`, so the skip follows the test however it is renamed.
 */
export const slow = { skip: process.env.npm_lifecycle_event === 'test:fast' ? 'slow; npm test runs it' : false };
